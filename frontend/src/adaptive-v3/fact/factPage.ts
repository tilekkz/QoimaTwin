/**
 * «Прогноз против факта»: one V3 coordinator run against one WMS shift export.
 * All numbers come from factCompare (same code for both sides); this file only loads, formats and draws.
 */
import './fact.css';
import {loadCoordinatorRun} from '../twin/coordinatorRun';
import {readXlsx,writeXlsx,type Sheet} from '../builder/xlsx';
import {compare,factTemplate,recordFromRun,recordFromSheets,FactImportError,type Comparison,type Metric,type ShiftRecord} from './factCompare';
import {setDataSource} from '../shell/sourceBadge';
import {SAMPLE_RUN_A,SAMPLE_RUN_B} from '../auth/samples';

const $=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
const esc=(s:unknown)=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]!));
const dateInput=$<HTMLInputElement>('fc-date'),endInput=$<HTMLInputElement>('fc-end');
const runInput=$<HTMLInputElement>('fc-run'),fileInput=$<HTMLInputElement>('fc-file'),startInput=$<HTMLInputElement>('fc-start'),bucketSel=$<HTMLSelectElement>('fc-bucket'),statusEl=$('fc-status');
function setStatus(text:string,kind:'ok'|'error'|'busy'='ok'){statusEl.textContent=text;statusEl.dataset.kind=kind;}

let forecast:{id:string;rec:ShiftRecord}|null=null,factSheets:{file:File;sheets:Sheet[]}|null=null,result:{id:string;file:{name:string};c:Comparison;clock:number}|null=null,selected='shipped',token=0;
runInput.value=new URL(location.href).searchParams.get('run')??'';

$('fc-template').addEventListener('click',()=>{
 const url=URL.createObjectURL(new Blob([writeXlsx(factTemplate()) as BlobPart],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
 const a=Object.assign(document.createElement('a'),{href:url,download:'qoima-fakt-smeny-shablon.xlsx'});a.click();setTimeout(()=>URL.revokeObjectURL(url),0);
});
$('fc-form').addEventListener('submit',e=>{e.preventDefault();void run();});
function sourceChanged(){token++;setStatus('Данные изменились. Нажмите «Сравнить».');}
runInput.addEventListener('input',sourceChanged);
fileInput.addEventListener('change',sourceChanged);
for(const control of [bucketSel,startInput,dateInput,endInput])control.addEventListener('change',()=>{
 if(result?.id===runInput.value.trim()&&result?.file===fileInput.files?.[0])void run();
});
const seconds=(v:string)=>{const [h,m]=v.split(':').map(Number);return v?h*3600+m*60:undefined;};

async function run(){
 const id=runInput.value.trim(),file=fileInput.files?.[0],mine=++token;
 if(!id||!file)return setStatus('Нужны и прогон, и файл факта.','error');
 try{
  setStatus('Считаем…','busy');
  if(forecast?.id!==id){
   let data;
   try{data=await loadCoordinatorRun(id);}
   catch(e){const m=(e as Error).message;throw Error(m==='RUN_ID_INVALID'?'ID прогона: только латиница, цифры, «_» и «-».':m.startsWith('RUN_HTTP_404')?`Прогон «${id}» не найден.`:m.startsWith('RUN_HTTP_')?`API ответил ошибкой (${m.split(':')[0].slice(9)}).`:'API недоступен. Запустите бэкенд и повторите.');}
   if(mine!==token)return;forecast={id,rec:recordFromRun(data)};
  }
  if(factSheets?.file!==file){
   let sheets;try{sheets=await readXlsx(new Uint8Array(await file.arrayBuffer()),true);}catch{throw Error('Файл не читается как .xlsx. Сохраните его в Excel как «Книга Excel (.xlsx)».');}
   if(mine!==token)return;factSheets={file,sheets};
  }
  const fact=recordFromSheets(factSheets.sheets,seconds(startInput.value),dateInput.value,seconds(endInput.value));
  const c=compare(forecast.rec,fact,+bucketSel.value);
  if(c.span_s<=0)throw Error('У прогона и факта нет общего времени: проверьте начало смены.');
  result={id,file,c,clock:fact.clock??0};
  nameFact('Факт');setDataSource('run',`прогон ${id.slice(0,8)} · факт ${file.name}`);
  setStatus(`Сравнено ${fmtSpan(c.span_s)}: заказов в факте ${fact.orders.length}, в прогоне ${forecast.rec.orders.length}. ${endInput.value?'Конец смены задан.':'окно по последнему событию файла.'}`);
  render();
 }catch(e){
  if(mine!==token)return;
  const p=e instanceof FactImportError?e.problems:null;
  setStatus(p?[`Ошибок в файле: ${p.length}`,...p.slice(0,12),...(p.length>12?[`… и ещё ${p.length-12}`]:[])].join('\n'):(e as Error).message,'error');
 }
}

const nameFact=(name:string)=>document.querySelectorAll('[data-fact-name]').forEach(e=>{e.textContent=name;});
/** Without a WMS export the page shows run A against run B in the place of the fact, and says so on the screen. */
async function example(){
 const mine=++token;
 try{
  setStatus('Загружаем пример…','busy');
  const [a,b]=await Promise.all([loadCoordinatorRun(SAMPLE_RUN_A),loadCoordinatorRun(SAMPLE_RUN_B)]);
  if(mine!==token)return;
  runInput.value=SAMPLE_RUN_A;bucketSel.value='900';
  forecast={id:SAMPLE_RUN_A,rec:recordFromRun(a)};
  result={id:SAMPLE_RUN_A,file:{name:'вместо факта — прогон B'},c:compare(forecast.rec,recordFromRun(b),900),clock:0};
  nameFact('Прогон B');setDataSource('run','пример · два прогона');
  setStatus('Пример: вместо выгрузки WMS взят второй прогон расчёта. Чтобы сверить со своей сменой, выберите файл и нажмите «Сравнить».');
  render();
 }catch{if(mine===token)setStatus('Укажите прогон и файл факта.');}
}
if(!runInput.value)void example();

/* ---------- formatting ---------- */
const fmtSpan=(s:number)=>{const t=Math.round(s),h=Math.floor(t/3600),m=Math.floor(t%3600/60),c=t%60;return [h&&`${h} ч`,m&&`${m} мин`,c&&`${c} с`].filter(Boolean).join(' ')||'0 с';};
const clockAt=(s:number)=>{const t=((Math.round(s)%86400)+86400)%86400;return `${String(Math.floor(t/3600)).padStart(2,'0')}:${String(Math.floor(t%3600/60)).padStart(2,'0')}`;};
const digits=(m:Metric)=>m.unit==='шт.'?0:1;
const fmt=(v:number|null|undefined,m:Metric)=>v==null?'—':`${v.toLocaleString('ru-RU',{maximumFractionDigits:digits(m),minimumFractionDigits:digits(m)})}${m.unit==='%'?' %':''}`;
/** Counts add up over the shift; times and shares are shown as the mean of the intervals that have a value. */
function total(m:Metric,xs:(number|null)[]){const v=xs.filter((x):x is number=>x!==null);if(!v.length)return null;const s=v.reduce((a,b)=>a+b,0);return m.unit==='шт.'?s:s/v.length;}
const pct=(w:number|null)=>w===null?'—':`${(w*100).toLocaleString('ru-RU',{maximumFractionDigits:1,minimumFractionDigits:1})} %`;

const dashHtml=(reason:string)=>`—<span class="fc-sub">${esc(reason)}</span>`;
const forecastNullReason=(m:Metric)=>m.key==='cycle'?'нет отгруженных заказов':m.key.startsWith('busy:')?'нет данных роли в прогоне':'нет данных прогона';
const factNullReason=(m:Metric)=>m.reason??(m.key==='cycle'?'нет отгруженных заказов':m.key.startsWith('busy:')?'нет данных роли в факте':'нет данных факта');
const wapeNullReason=(m:Metric)=>{
 if(m.reason)return m.reason;
 return m.fact.some((a,i)=>a!==null&&m.forecast[i]!==null)?'сумма факта равна 0':'нет общих данных для сравнения';
};
const intervalNullReason=(m:Metric,side:'forecast'|'fact')=>side==='fact'&&m.reason?m.reason:m.key==='cycle'?'нет отгрузок в интервале':side==='forecast'?'нет данных прогона':'нет данных факта';

function render(){
 if(!result)return;
 const {id,file,c,clock}=result;
 $('fc-empty').hidden=true;$('fc-result').hidden=false;
 $('fc-window').textContent=`Смена ${clockAt(clock)}–${clockAt(clock+c.span_s)} · интервал ${fmtSpan(c.bucket_s)} · прогон ${id} · ${file.name}`;
 $<HTMLAnchorElement>('fc-3d').href=`twin-v3.html?run=${encodeURIComponent(id)}`;
 if(!c.metrics.some(m=>m.key===selected))selected='shipped';
 $('fc-summary').innerHTML=c.metrics.map(m=>{
  const fTotal=total(m,m.forecast),aTotal=total(m,m.fact);
  const avg=m.unit!=='шт.'?' title="Среднее по интервалам"':'';
  const fCell=fTotal===null?dashHtml(forecastNullReason(m)):fmt(fTotal,m);
  const aCell=aTotal===null?dashHtml(factNullReason(m)):fmt(aTotal,m);
  const wCell=m.wape===null?dashHtml(wapeNullReason(m)):pct(m.wape);
  return `<tr data-key="${esc(m.key)}" tabindex="0" aria-selected="${m.key===selected}"><th scope="row">${esc(m.label)}${m.unit==='мин'?', мин':''}</th><td class="n"${avg}>${fCell}</td><td class="n"${avg}>${aCell}</td><td class="n">${wCell}</td></tr>`;
 }).join('');
 for(const tr of $('fc-summary').querySelectorAll<HTMLTableRowElement>('tr')){
  const pick=()=>{selected=tr.dataset.key!;render();};
  tr.addEventListener('click',pick);tr.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();pick();}});
 }
 const m=c.metrics.find(x=>x.key===selected)!;
 $('fc-chart-title').textContent=`${m.label}${m.unit==='мин'?', мин':m.unit==='%'?', %':''} · WAPE ${m.wape===null?`— (${wapeNullReason(m)})`:pct(m.wape)}`;
 const label=(i:number)=>`${clockAt(clock+c.starts[i])}–${clockAt(clock+Math.min(c.span_s,c.starts[i]+c.bucket_s))}`;
 $('fc-intervals').innerHTML=c.starts.map((_,i)=>{const f=m.forecast[i],a=m.fact[i];
  const fCell=f==null?dashHtml(intervalNullReason(m,'forecast')):fmt(f,m);
  const aCell=a==null?dashHtml(intervalNullReason(m,'fact')):fmt(a,m);
  const dCell=f==null||a==null?dashHtml(a==null&&m.reason?m.reason:'нет обеих величин'):(f-a>0?'+':'')+fmt(f-a,m);
  return `<tr><th scope="row">${label(i)}</th><td class="n">${fCell}</td><td class="n">${aCell}</td><td class="n">${dCell}</td></tr>`;}).join('');
 chart(m,c,label);
}

/* ---------- chart: paired bars per interval, one axis from zero ---------- */
const NS='http://www.w3.org/2000/svg';
function chart(m:Metric,c:Comparison,label:(i:number)=>string){
 const svg=$('fc-svg') as unknown as SVGSVGElement,tip=$('fc-tip'),W=Math.max(320,svg.parentElement!.clientWidth),H=260,pad={l:48,r:12,t:12,b:34};
 svg.setAttribute('viewBox',`0 0 ${W} ${H}`);svg.setAttribute('aria-label',`${m.label}: прогноз и факт по интервалам`);svg.replaceChildren();
 const values=[...m.forecast,...m.fact].filter((x):x is number=>x!==null),max=Math.max(m.unit==='%'?100:1,...values);
 const step=niceStep(max/4),top=Math.ceil(max/step)*step,y=(v:number)=>pad.t+(H-pad.t-pad.b)*(1-v/top),n=c.starts.length,band=(W-pad.l-pad.r)/n;
 const el=(tag:string,attrs:Record<string,string|number>,text?:string)=>{const e=document.createElementNS(NS,tag);for(const k in attrs)e.setAttribute(k,String(attrs[k]));if(text!==undefined)e.textContent=text;svg.append(e);return e;};
 for(let v=0;v<=top+1e-9;v+=step){
  el('line',{x1:pad.l,x2:W-pad.r,y1:y(v),y2:y(v),class:v?'grid':'axis'});
  el('text',{x:pad.l-8,y:y(v)+4,class:'tick','text-anchor':'end'},v.toLocaleString('ru-RU',{maximumFractionDigits:2}));
 }
 const every=Math.ceil(n/Math.max(1,Math.floor((W-pad.l-pad.r)/64)));
 const bar=(x:number,w:number,v:number,cls:string)=>{
  const y0=y(0),y1=y(v),r=Math.min(4,w/2,y0-y1);
  el('path',{class:y0-y1<.5?`${cls} zero`:cls,d:y0-y1<.5?`M${x},${y0}h${w}`:`M${x},${y0}V${y1+r}Q${x},${y1} ${x+r},${y1}H${x+w-r}Q${x+w},${y1} ${x+w},${y1+r}V${y0}Z`});
 };
 c.starts.forEach((_,i)=>{
  const x0=pad.l+i*band,group=Math.min(56,band*.7),w=(group-2)/2,gx=x0+(band-group)/2;
  if(m.forecast[i]!==null)bar(gx,w,m.forecast[i]!,'b-forecast');
  if(m.fact[i]!==null)bar(gx+w+2,w,m.fact[i]!,'b-fact');
  if(i%every===0)el('text',{x:x0+band/2,y:H-pad.b+18,class:'tick','text-anchor':'middle'},label(i).split('–')[0]);
  const fmtTip=(v:number|null,side:'forecast'|'fact')=>v==null?`— (${intervalNullReason(m,side)})`:fmt(v,m);
  const hit=el('rect',{x:x0,y:pad.t,width:band,height:H-pad.t-pad.b,class:'hit',tabindex:0,'aria-label':`${label(i)}: прогноз ${fmtTip(m.forecast[i],'forecast')}, факт ${fmtTip(m.fact[i],'fact')}`});
  const show=()=>{tip.hidden=false;tip.innerHTML=`<b>${label(i)}</b><span><i class="k-forecast"></i>Прогноз ${esc(fmtTip(m.forecast[i],'forecast'))}</span><span><i class="k-fact"></i>Факт ${esc(fmtTip(m.fact[i],'fact'))}</span>`;
   tip.style.left=`${Math.min(85,Math.max(15,(x0+band/2)/W*100))}%`;hit.classList.add('on');};
  const hide=()=>{tip.hidden=true;hit.classList.remove('on');};
  hit.addEventListener('pointerenter',show);hit.addEventListener('pointerleave',hide);hit.addEventListener('focus',show);hit.addEventListener('blur',hide);
 });
}
function niceStep(raw:number){const p=10**Math.floor(Math.log10(raw||1)),f=raw/p;return (f<=1?1:f<=2?2:f<=5?5:10)*p;}
addEventListener('resize',()=>{if(result)render();});
