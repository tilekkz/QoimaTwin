import {test,expect,type Page} from '@playwright/test';
import {readFileSync,existsSync} from 'node:fs';
import {loadCoordinatorRun} from '../src/adaptive-v3/twin/coordinatorRun';
import {compare,factTemplate,recordFromRun,recordFromSheets,roleOf,wape,FactImportError,type ShiftRecord} from '../src/adaptive-v3/fact/factCompare';
import {readXlsx,writeXlsx,type Sheet} from '../src/adaptive-v3/builder/xlsx';

import {zipSync,unzipSync,strToU8,strFromU8} from 'three/addons/libs/fflate.module.js';
import {routeApiDefaults} from './api-defaults';

const dir=new URL('./fixtures/coordinator-run/',import.meta.url);
const kpis=JSON.parse(readFileSync(new URL('backend-kpis.json',dir),'utf8')) as {run_id:string;observation_end_tick:number;change_points:[number,Record<string,number>][]};
/** Serves the stored API responses of a real coordinator run. */
async function fixtureRun(){
 const file=(p:string)=>new URL('api/'+p,dir);
 const fake=async(u:string)=>{
  const rest=u.replace(/^\/api\/v3\/coordinator-runs\/[^/?]+/,''),p=rest===''?'status.json':rest==='/manifest'?'manifest.json':rest.startsWith('/checkpoint')?'checkpoint.json':rest.startsWith('/files/')?`files/${rest.slice(7)}.json`:'';
  return p&&existsSync(file(p))?new Response(readFileSync(file(p))):new Response('',{status:404});
 };
 return loadCoordinatorRun(kpis.run_id,fake);
}
/** Moments where a backend counter grows by one (the backend's settled-state reducer, not our code). */
const steps=(key:string)=>{const out:number[]=[];let prev=0;for(const [tick,c] of kpis.change_points){for(let k=prev;k<c[key];k++)out.push(tick/1e6);prev=c[key];}return out;};

test('the forecast side of a real run agrees with the backend counters',async()=>{
 const rec=recordFromRun(await fixtureRun());
 expect(rec.end).toBe(kpis.observation_end_tick/1e6);
 expect(rec.orders.map(o=>o.arrived).sort((a,b)=>a!-b!)).toEqual(steps('orders_arrived'));
 expect(rec.orders.map(o=>o.shipped).filter(s=>s!==null).sort((a,b)=>a!-b!)).toEqual(steps('shipped'));
 // Σ work seconds = ∫ workers_busy dt over the observed shift.
 let integral=0;kpis.change_points.forEach(([tick,c],i)=>{const next=kpis.change_points[i+1]?.[0]??kpis.observation_end_tick;integral+=c.workers_busy*(next-tick)/1e6;});
 expect(rec.work.reduce((t,w)=>t+w.end-w.start,0)).toBeCloseTo(integral,6);
});

const sheets=(orders:(string|number|null)[][],work:(string|number|null)[][]=[],staff:(string|number|null)[][]=[]):Sheet[]=>[
 {name:'Заказы',rows:[['Заказ','Поступил','Отгружен'],...orders]},
 {name:'Работы',rows:[['Сотрудник','Роль','Начало','Конец'],...work]},
 {name:'Персонал',rows:[['Сотрудник','Роль'],...staff]},
];

test('a hand-counted shift: series, cycle time, busy share and WAPE',()=>{
 // Fact: shift from 08:00, intervals of 30 min.
 const fact=recordFromSheets(sheets(
  [['A','2026-12-09 08:05','2026-12-09 08:25'],['B','09.12.2026 08:20','09.12.2026 08:50'],['C','2026-12-09 08:40',null],['D','2026-12-09 08:45','2026-12-09 09:00']],
  [['P1','Комплектовщик','2026-12-09 08:00','2026-12-09 08:30'],['P1','комплектовщик','2026-12-09 08:45','2026-12-09 09:00']],
  [['P1','Комплектовщик'],['P2','Комплектовщик']]),8*3600);
 expect(fact.end).toBeCloseTo(3600,6);
 const forecast:ShiftRecord={end:3600,orders:[{id:'1',arrived:0,shipped:1800},{id:'2',arrived:600,shipped:2400},{id:'3',arrived:2000,shipped:null}],
  work:[{actor:'P01',role:'picker',start:0,end:3600}],staff:[{actor:'P01',role:'picker'},{actor:'P02',role:'picker'}]};
 const c=compare(forecast,{...fact,end:3600},1800);
 const m=Object.fromEntries(c.metrics.map(x=>[x.key,x]));
 const close=(xs:(number|null)[],ys:(number|null)[])=>{expect(xs.length).toBe(ys.length);xs.forEach((x,i)=>ys[i]===null?expect(x).toBeNull():expect(x!).toBeCloseTo(ys[i]!,6));};
 expect(c.starts).toEqual([0,1800]);
 close(m.arrived.fact,[2,2]);close(m.arrived.forecast,[2,1]);expect(m.arrived.wape).toBeCloseTo(1/4,12);
 // D ships at 09:00, the last moment of the compared time: it belongs to the last interval.
 close(m.shipped.fact,[1,2]);close(m.shipped.forecast,[0,2]);expect(m.shipped.wape).toBeCloseTo(1/3,12);
 close(m.cycle.fact,[20,22.5]);close(m.cycle.forecast,[null,30]);
 expect(m.cycle.wape).toBeCloseTo(7.5/22.5,9);// only the interval where both have shipments counts
 // Picker busy: fact 30 min of 2×30 min, then 15 of 2×30; forecast 30 of 2×30 in each.
 close(m['busy:picker'].fact,[50,25]);close(m['busy:picker'].forecast,[50,50]);expect(m['busy:picker'].wape).toBeCloseTo(25/75,9);
 expect(wape([1,null,3],[0,5,0])).toBeNull();
});

test('the Excel template round-trips and wrong cells are named',async()=>{
 const template=await readXlsx(writeXlsx(factTemplate()));
 expect(template.map(s=>s.name)).toEqual(['Заказы','Работы','Персонал','Как заполнить']);
 expect(()=>recordFromSheets(template)).toThrow(FactImportError);
 // Excel date-time cells (serial days) and text give the same record; without a start the shift starts on the hour.
 const serial=(h:number,m:number)=>46000+(h*60+m)/1440;
 const a=recordFromSheets(await readXlsx(writeXlsx(sheets([['X',serial(8,10),serial(8,40)]])))),b=recordFromSheets(sheets([['X','08:10','08:40']]));
 expect(a.orders[0].arrived).toBeCloseTo(600,6);expect(a.orders[0].shipped).toBeCloseTo(2400,6);
 expect(b.orders[0].arrived).toBeCloseTo(600,6);expect(b.orders[0].shipped).toBeCloseTo(2400,6);
 // An unshipped order leaves the cell blank; a real .xlsx then has no cell there at all.
 const open=recordFromSheets(await readXlsx(writeXlsx(sheets([['X','08:10','08:40'],['Y','08:20',null]]))));
 expect(open.orders.map(o=>o.shipped)).toEqual([2400,null]);
 try{recordFromSheets(sheets([['A','08:10','08:00'],['','soon',null]],[['P1','Комплектовщик','09:00','08:00']]));throw Error('no error');}
 catch(e){expect((e as FactImportError).problems).toEqual(['Заказы!C2: отгружен раньше, чем поступил.','Заказы!B3: «soon» — не время.','Заказы!A3: пустой номер заказа.','Работы!D2: конец раньше начала.']);}
 expect(()=>recordFromSheets([{name:'Заказы',rows:[['Номер','Когда']]}])).toThrow(FactImportError);
 expect([roleOf('Водитель погрузчика'),roleOf('Приемщик'),roleOf('Кладовщик')]).toEqual(['forklift_driver','receiver','кладовщик']);
});

/** A fact workbook holding exactly the run's own shift: every WAPE must come out 0. */
function sheetsOf(rec:ShiftRecord):Sheet[]{
 const base=(Date.UTC(2026,11,9,8)-Date.UTC(1899,11,30))/864e5,at=(s:number|null)=>s===null?'':base+s/86400;
 // Primary assignments in this stored shift; its journal contains no temporary role intents.
 const role=(actor:string)=>({P:'picker',K:'packer',S:'shipper',F:'forklift_driver',R:'receiver'}[actor[0]]!);
 const [orders,work,staff]=factTemplate();
 orders.rows.push(...rec.orders.map(o=>[o.id,at(o.arrived),at(o.shipped)]));
 work.rows.push(...rec.work.map(w=>[w.actor,role(w.actor),at(w.start),at(w.end)]));
 staff.rows.push(...rec.staff.map(p=>[p.actor,role(p.actor)]));
 return [orders,work,staff];
}
async function openPage(page:Page){
 const baseURL=(process.env.QOIMA_TEST_BASE_URL||'http://127.0.0.1:4173').replace(/\/$/,'');
 await routeApiDefaults(page);
 await page.route('**/api/v3/coordinator-runs/**',route=>{
  const rest=new URL(route.request().url()).pathname.replace(/^\/api\/v3\/coordinator-runs\/[^/]+/,'');
  const p=rest===''?'status.json':rest==='/manifest'?'manifest.json':rest==='/checkpoint'?'checkpoint.json':rest.startsWith('/files/')?`files/${rest.slice(7)}.json`:'';
  return p?route.fulfill({contentType:'application/json',body:readFileSync(new URL('api/'+p,dir))}):route.fulfill({status:404,body:'{}'});
 });
 await page.goto(`${baseURL}/fact-v3.html?run=${kpis.run_id}`);
}
test('the page: run plus its own shift as fact gives WAPE 0, bad files are explained',async({page})=>{
 const errors:string[]=[];page.on('pageerror',e=>errors.push(String(e)));
 await openPage(page);
 await expect(page.locator('#fc-run')).toHaveValue(kpis.run_id);
 const xlsx='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
 await page.locator('#fc-file').setInputFiles({name:'not-xlsx.xlsx',mimeType:xlsx,buffer:Buffer.from('hello')});
 await page.locator('#fc-form button[type=submit]').click();
 await expect(page.locator('#fc-status')).toHaveAttribute('data-kind','error');
 await expect(page.locator('#fc-status')).toContainText('.xlsx');

 const rec=recordFromRun(await fixtureRun());
 const workbook=writeXlsx(sheetsOf(rec));
 const actual=recordFromSheets(await readXlsx(workbook,true));
 const idle=['busy:forklift_driver','busy:receiver'];
 for(const m of compare(rec,actual,900).metrics)expect(m.wape,m.key).toBe(idle.includes(m.key)?null:0);
 await page.locator('#fc-file').setInputFiles({name:'fact.xlsx',mimeType:xlsx,buffer:Buffer.from(workbook)});
 await page.locator('#fc-bucket').selectOption('900');
 await page.locator('#fc-form button[type=submit]').click();
 await expect(page.locator('#fc-result')).toBeVisible();
 const rows=await page.locator('#fc-summary tr').evaluateAll(trs=>trs.map(tr=>[...tr.children].map(c=>c.textContent!.trim())));
 const keys=await page.locator('#fc-summary tr').evaluateAll(trs=>trs.map(tr=>tr.getAttribute('data-key')));
 expect(keys).toEqual(['arrived','shipped','cycle','busy:forklift_driver','busy:packer','busy:picker','busy:receiver','busy:shipper']);
 rows.forEach(([,f,a,w],i)=>{
  expect(a).toBe(f);
  if(idle.includes(keys[i]!)){expect(w).toContain('—');expect(w).toContain('сумма факта равна 0');}
  else expect(w).toBe('0,0 %');
 });
 await expect(page.locator('#fc-status')).toContainText('окно по последнему событию файла');
 expect(rows.find(r=>r[0].startsWith('Отгружено'))?.[1]).toBe(String(rec.orders.filter(o=>o.shipped!==null).length));
 await expect(page.locator('[data-qoima-source]')).toContainText(/прогон/i);
 // Picking a row redraws the chart for it; every interval has a tooltip.
 await page.locator('#fc-summary tr').first().click();
 await expect(page.locator('#fc-chart-title')).toContainText(rows[0][0].split(',')[0]);
 await page.locator('#fc-svg .hit').first().hover();
 await expect(page.locator('#fc-tip')).toBeVisible();
 await expect(page.locator('#fc-3d')).toHaveAttribute('href',`twin-v3.html?run=${kpis.run_id}`);
 expect(errors).toEqual([]);
});

const problems=(book:Sheet[])=>{
 try{recordFromSheets(book);}catch(e){if(e instanceof FactImportError)return e.problems;throw e;}
 return [];
};
test('missing work differs from a supplied empty work log',()=>{
 const book=sheets([['A','08:00','09:00']],[],[['P1','picker']]),known=recordFromSheets(book);
 const unknown=recordFromSheets([book[0],book[2]]);
 const metric=compare(known,unknown).metrics.find(x=>x.key==='busy:picker')!;
 expect([metric.forecast,metric.fact,metric.wape]).toEqual([[0],[null],null]);
 expect(metric.reason).toContain('Работы');
});
test('journal role boundaries classify operations and share the WMS headcount rule',async()=>{
 const run=await fixtureRun(),sample=run.events.find(e=>e.kind==='operation_started')!;
 const starts=[0,1,2,3,4],view={actor_id:'P01',intent_id:'help',departed_tick:1e6,activated_tick:2e6,return_started_tick:3e6,restored_tick:4e6};
 const work=starts.map(t=>({...sample,actor_id:'P01',tick:t*1e6,operation:{...sample.operation!,start_tick:t*1e6,planned_end_tick:(t+1)*1e6}}));
 const forecast=recordFromRun({...run,horizon_tick:5e6,checkpoint:{...run.checkpoint,workers:[{actor_id:'P01',node:''},{actor_id:'K01',node:''}]},
  events:[...work,{...sample,kind:'role_restored',tick:4e6,role_view:view}]});
 const roles=['picker','transition','packer','transition','picker'];
 expect(forecast.work.map(x=>x.role)).toEqual(roles);
 const fact=recordFromSheets(sheets([['X','00:00','00:00:05']],roles.map((r,i)=>['P01',r,i/86400,(i+1)/86400]),[['P01','picker'],['K01','packer']]));
 const m=compare(forecast,fact).metrics.find(x=>x.key==='busy:packer')!;
 expect([m.forecast,m.fact,m.wape]).toEqual([[10],[10],0]);
});
test('mixed clock and calendar cells require one identifiable shift date',()=>{
 const book=sheets([['A','08:00','2026-12-09 08:30']]);
 expect(recordFromSheets(book).orders[0]).toEqual({id:'A',arrived:0,shipped:1800});
 book[0].rows.push(['B','2026-12-10 09:00',null]);
 expect(problems(book).join()).toContain('Заказы!B2');
 expect(recordFromSheets(book,28800,'2026-12-09').orders[0].shipped).toBe(1800);
});
test('events and the common endpoint share integer millisecond buckets',()=>{
 const times=[899.9996,1800,1800.001],fact=recordFromSheets(sheets(times.map((t,i)=>[String(i),t/86400,null])),0,undefined,1800);
 const run={...fact,end:1800.0004,orders:times.map((arrived,i)=>({id:String(i),arrived,shipped:null}))};
 const c=compare(run,{...fact,end:1800.0004},900);
 expect(c.span_s).toBe(1800);expect(c.metrics[0].forecast).toEqual([0,2]);
 expect(c.metrics[0].fact).toEqual([0,2]);expect(c.metrics[0].wape).toBe(0);
});
test('duplicate orders identify both rows and overlapping tasks are unioned per actor',()=>{
 const duplicate=problems(sheets([['A','08:00',null],['A','08:10',null]])).join();
 expect(duplicate).toContain('Заказы!A2');expect(duplicate).toContain('Заказы!A3');
 // Defect #2: overlapping work rows for the same actor (batch picking) are accepted and unioned in series().
 const batch=recordFromSheets(sheets(
  [['A','08:00','09:00']],
  [['P1','picker','08:00','08:30'],['P1','picker','08:15','08:45']],
  [['P1','picker']]),8*3600,undefined,9*3600);
 const busy=compare(batch,batch,3600).metrics.find(m=>m.key==='busy:picker')!;
 expect(busy.fact[0]).toBeCloseTo(75,6);
 // Direct compare() with overlapping intervals also unions per actor instead of double-counting.
 const direct:ShiftRecord={end:3600,orders:[{id:'A',arrived:0,shipped:3600}],
  work:[{actor:'P1',role:'picker',start:0,end:1800},{actor:'P1',role:'picker',start:900,end:2700},{actor:'',role:'picker',start:0,end:3600}],
  staff:[{actor:'P1',role:'picker'}]};
 expect(compare(direct,direct,3600).metrics.find(m=>m.key==='busy:picker')!.fact[0]).toBeCloseTo(75,6);
 // Empty actor rows report only missing actor, never false overlap diagnostics.
 const emptyActors=problems(sheets([['A','08:00','09:00']],[['','picker','08:00','08:30'],['','picker','08:15','08:45']]));
 expect(emptyActors).toEqual(['Работы!A2: пустой сотрудник.','Работы!A3: пустой сотрудник.']);
});
test('explicit shift date retains full carry-in cycle at shipment',()=>{
 const rec=recordFromSheets(sheets([['A','2026-12-09 23:50','2026-12-10 08:10']]),28800,'2026-12-10');
 expect(rec.orders[0].arrived).toBe(-29400);
 expect(compare(rec,rec).metrics.map(m=>m.fact)).toEqual([[0],[1],[500]]);
});
test('explicit cutoff includes forecast shipments during the quiet tail',()=>{
 const book=sheets([['A','08:00','09:00']]),fact=recordFromSheets(book,28800,undefined,36000);
 const run={...fact,orders:[...fact.orders,{id:'B',arrived:0,shipped:5400}]};
 expect(recordFromSheets(book,28800).end).toBe(3600);
 expect(fact.end).toBe(7200);expect(compare(run,fact).metrics[1].wape).toBe(1);
 const night=recordFromSheets(sheets([['B','23:50','00:10']]),23*3600,'2026-12-10',3600);
 expect([night.end,night.orders[0].shipped]).toEqual([7200,4200]);
});
test('exact and distinct headers take precedence and ambiguous columns fail',()=>{
 const book=sheets([]);book[0].rows=[['Order Created','Order ID','Shipped'],['08:10',null,'09:00']];
 expect(problems(book)).toEqual(['Заказы!B2: пустой номер заказа.']);
 for(const head of [['Order Created','Shipped'],['Order ID','Order ID','Order Created','Shipped']]){
  book[0].rows=[head];expect(problems(book).join()).toContain('Заказы!1');
 }
});
test('impossible calendar dates and clock fields name the original cells',()=>{
 for(const value of ['2026-02-31 08:00','31.04.2026 08:00','08:90','24:00','08:01:60'])
  expect(problems(sheets([['A',value,null]]))).toEqual([`Заказы!B2: «${value}» — не время.`]);
});
/** Change SpreadsheetML parts inside a valid workbook (the template writer emits plain cells). */
function typedBook(date1904:boolean,type:string,value:string){
 const day=(Date.UTC(2026,11,9,8)-Date.UTC(1899,11,30))/864e5-(date1904?1462:0);
 const files=unzipSync(writeXlsx(sheets([['A',day,12345]]))),key='xl/worksheets/sheet1.xml';
 files[key]=strToU8(strFromU8(files[key]).replace('<c r="C2"><v>12345</v></c>',`<c r="C2" t="${type}"><v>${value}</v></c>`));
 if(date1904)files['xl/workbook.xml']=strToU8(strFromU8(files['xl/workbook.xml']).replace('<sheets>','<workbookPr date1904="1"/><sheets>'));
 return zipSync(files);
}
test('both workbook epochs agree with ISO date cells and Excel errors retain their addresses',async()=>{
 for(const epoch of [false,true]){
  const book=await readXlsx(typedBook(epoch,'d','2026-12-09T08:30:00.000'),true);
  expect(recordFromSheets(book).orders[0].shipped).toBe(1800);
 }
 const bytes=typedBook(false,'e','#VALUE!');
 expect(problems(await readXlsx(bytes,true))).toEqual(['Заказы!C2: #VALUE!.']);
 expect((await readXlsx(bytes))[0].rows[1][2]).toBeNull();
});
test('each populated roster row needs an actor and a role',()=>{
 expect(problems(sheets([['A','08:00','09:00']],[],[['P1','picker'],[null,'picker'],['P2',null]]))).toEqual([
  'Персонал!A3: пустой сотрудник.','Персонал!B4: пустая роль.']);
});
test('100000 orders retain the earliest arrival and latest observation',()=>{
 const book=sheets([]);for(let i=0;i<100000;i++)book[0].rows.push([String(i),i===99999?'07:00':'08:00',i===50000?'10:00':null]);
 const rec=recordFromSheets(book);expect([rec.orders.length,rec.clock,rec.end]).toEqual([100000,25200,10800]);
});
test('diagnostics name columns after Z',()=>{
 const book=sheets([]);book[0].rows=[['Заказ','Поступил',...Array(24).fill(''),'Отгружен'],['A','08:00',...Array(24).fill(null),'bad']];
 expect(problems(book)).toEqual(['Заказы!AA2: «bad» — не время.']);
});
const upload=(name:string,buffer:Uint8Array)=>({name,mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:Buffer.from(buffer)});
test('failed replacement preserves successful run, file, window and link across redraws',async({page})=>{
 await openPage(page);
 await page.locator('#fc-file').setInputFiles(upload('first.xlsx',writeXlsx(sheets([['A','08:00','09:00']]))));
 await page.getByLabel('Дата смены').fill('2026-12-10');await page.getByLabel('Конец смены').fill('10:00');
 await page.locator('#fc-form button[type=submit]').click();await expect(page.locator('#fc-status')).toContainText('Конец смены задан');
 const window=await page.locator('#fc-window').innerText(),data=await page.locator('#fc-summary').innerText();
 await page.locator('#fc-run').fill('replacement');await page.locator('#fc-file').setInputFiles(upload('bad.xlsx',Buffer.from('bad')));
 await page.locator('#fc-form button[type=submit]').click();await expect(page.locator('#fc-status')).toHaveAttribute('data-kind','error');
 await page.setViewportSize({width:980,height:700});await page.locator('#fc-summary tr').first().click();
 await expect(page.locator('#fc-window')).toHaveText(window);expect(window).toContain('first.xlsx');
 expect(await page.locator('#fc-summary').innerText()).toBe(data);
 await expect(page.locator('#fc-3d')).toHaveAttribute('href',`twin-v3.html?run=${kpis.run_id}`);
});
for(const source of ['file','run'])test(`changing ${source} cancels an in-flight comparison`,async({page})=>{
 await openPage(page);
 const file=upload('first.xlsx',writeXlsx(sheets([['A','08:00','09:00']])));
 await page.locator('#fc-file').setInputFiles(file);
 await page.evaluate(()=>{
  const read=File.prototype.arrayBuffer;
  File.prototype.arrayBuffer=async function(){
   const bytes=await read.call(this);
   await new Promise<void>(resolve=>{document.addEventListener('release-read',()=>resolve(),{once:true});document.body.dataset.read='waiting';});
   return bytes;
  };
 });
 await page.locator('#fc-form button[type=submit]').click();await expect(page.locator('body')).toHaveAttribute('data-read','waiting');
 if(source==='file')await page.locator('#fc-file').setInputFiles({...file,name:'second.xlsx'});else await page.locator('#fc-run').fill('second');
 await page.evaluate(async()=>{document.dispatchEvent(new Event('release-read'));await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
 await expect(page.locator('#fc-status')).toContainText('Нажмите «Сравнить»');await expect(page.locator('#fc-result')).toBeHidden();
});

test('defect #5: shift-date carry-in without start, overnight post-cutoff, omitted start, and post-midnight calendar',()=>{
 // 5.1 Explicit shiftDate without startOfDay + carry-in order from previous day.
 const carry=recordFromSheets(sheets([['A','2026-12-09 23:50','2026-12-10 08:10']]),undefined,'2026-12-10');
 expect([carry.clock,carry.orders[0].arrived,carry.orders[0].shipped,carry.end]).toEqual([0,-600,29400,29400]);
 // 5.2a Overnight shift with clock-only shipment past endOfDay.
 const pastCutoff=recordFromSheets(sheets([['B','23:50','01:05']]),23*3600,'2026-12-10',3600);
 expect([pastCutoff.orders[0].arrived,pastCutoff.orders[0].shipped,pastCutoff.end]).toEqual([3000,7500,7200]);
 // 5.2b Overnight shift with startOfDay omitted and endOfDay given.
 const omittedStart=recordFromSheets(sheets([['B','23:50','00:10']]),undefined,undefined,3600);
 expect([omittedStart.clock,omittedStart.orders[0].arrived,omittedStart.orders[0].shipped,omittedStart.end]).toEqual([23*3600,3000,4200,7200]);
 // 5.3 Overnight shift without shiftDate whose first calendar-dated order is after midnight.
 const afterMidnight=recordFromSheets(sheets([['A','2026-12-10 00:10','2026-12-10 00:40']]),23*3600,undefined,3600);
 expect([afterMidnight.orders[0].arrived,afterMidnight.orders[0].shipped,afterMidnight.end]).toEqual([4200,6000,7200]);
 const cmp=compare(afterMidnight,afterMidnight,3600);
 expect(cmp.metrics[0].fact).toEqual([0,1]);expect(cmp.metrics[1].fact).toEqual([0,1]);
});

test('defect #7: recordFromRun excludes post-horizon operations from work',async()=>{
 const run=await fixtureRun(),sample=run.events.find(e=>e.kind==='operation_started')!;
 const postOp={...sample,seq:999999,actor_id:'K01',tick:910e6,operation:{...sample.operation!,start_tick:910e6,planned_end_tick:950e6}};
 const inOp={...sample,seq:1,actor_id:'P01',tick:100e6,operation:{...sample.operation!,start_tick:100e6,planned_end_tick:200e6}};
 const rec=recordFromRun({...run,horizon_tick:900e6,checkpoint:{...run.checkpoint,workers:[{actor_id:'P01',node:''}]},events:[inOp,postOp]});
 expect(rec.work).toHaveLength(1);
 expect(rec.work[0]).toMatchObject({actor:'P01',start:100,end:200});
 expect(rec.work.every(w=>w.start<900&&w.end>=w.start)).toBe(true);
});

test('defect #9: fact page displays visible reason text on dash cells in summary and interval tables',async({page})=>{
 await openPage(page);
 const book=sheets([['A','08:00','08:30']],[],[['P1','picker']]);
 const noWorkBytes=writeXlsx([book[0],book[2]]);
 await page.locator('#fc-file').setInputFiles(upload('no-work.xlsx',noWorkBytes));
 await page.locator('#fc-form button[type=submit]').click();
 await expect(page.locator('#fc-result')).toBeVisible();
 const pickerRow=page.locator('#fc-summary tr[data-key="busy:picker"]');
 await expect(pickerRow.locator('td').nth(1)).toContainText('—');
 await expect(pickerRow.locator('td').nth(1)).toContainText('В файле нет листа «Работы».');
 await expect(pickerRow.locator('td').nth(2)).toContainText('В файле нет листа «Работы».');
 await pickerRow.click();
 await expect(page.locator('#fc-chart-title')).toContainText('В файле нет листа «Работы».');
 await page.locator('.fc-detail summary').click();
 const firstInterval=page.locator('#fc-intervals tr').first();
 await expect(firstInterval.locator('td').nth(1)).toContainText('В файле нет листа «Работы».');
 await expect(firstInterval.locator('td').nth(2)).toContainText('В файле нет листа «Работы».');
});

test('defect #10: integer-ms timestamp comparisons accept equal Excel 15-digit serial and text times',()=>{
 const serial15=46365.3402777778; // 2026-12-09 08:10 rounded to 15 digits (> exact 46365.34027777778 by 0.0019 ms)
 const rec=recordFromSheets(sheets(
  [['A',serial15,'2026-12-09 08:10']],
  [['P1','picker',serial15,'2026-12-09 08:10']],
  [['P1','picker']]));
 expect(rec.orders[0].shipped).toBe(rec.orders[0].arrived);
 expect(rec.work[0].end).toBe(rec.work[0].start);
});

test('defect #14: Excel error cell in required column emits only the Excel error',async()=>{
 const files=unzipSync(writeXlsx(sheets([['A',12345,'08:30']]))),key='xl/worksheets/sheet1.xml';
 files[key]=strToU8(strFromU8(files[key]).replace('<c r="B2"><v>12345</v></c>','<c r="B2" t="e"><v>#VALUE!</v></c>'));
 const parsed=await readXlsx(zipSync(files),true);
 expect(problems(parsed)).toEqual(['Заказы!B2: #VALUE!.']);
});

test('defect #15: ISO timestamps with timezone offset or Z are rejected while naive ISO works',async()=>{
 const tzMsg='время с часовым поясом не поддерживается — укажите местное время';
 for(const bad of ['2026-12-09T08:15:00+05:00','2026-12-09T08:15:00Z']){
  const fromCell=problems(await readXlsx(typedBook(false,'d',bad),true));
  expect(fromCell).toEqual([`Заказы!C2: ${tzMsg}.`]);
  const fromText=problems(sheets([['A','2026-12-09 08:00',bad]]));
  expect(fromText).toEqual([`Заказы!C2: ${tzMsg}.`]);
 }
 const naiveCell=await readXlsx(typedBook(false,'d','2026-12-09T08:15:00'),true);
 expect(recordFromSheets(naiveCell).orders[0].shipped).toBe(900);
 const naiveText=recordFromSheets(sheets([['A','2026-12-09 08:00','2026-12-09T08:15:00']]));
 expect(naiveText.orders[0].shipped).toBe(900);
});
