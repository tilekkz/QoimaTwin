import type {DispatchAlert,DispatchRecommendation} from './twinDispatcher';
import {forecastCountdown,openForecasts} from './twinForecast';
import type {RobotMoment,RobotMomentKind,RobotMoments} from './twinRobotMoments';
import {bestOption,simulateGateClosure,WHATIF,type WhatIfOption,type WhatIfPort,type WhatIfResult} from './twinWhatIf';

/** Concept shell of the warehouse assistant: matches a question to a known topic, reads the demo shift and
 *  moves the camera. No language model is connected, and the panel says so. */
export type AssistantContext={
 t:number;alerts:readonly DispatchAlert[];recommendations:readonly DispatchRecommendation[];
 late:{A:number;B:number}|null;problems:readonly {title:string;cause:string;zone:string}[];
};
export type RobotCounts={total:number;working:number;charging:number;yielding:number;waiting:number};
export type AssistantDeps={
 root:HTMLElement;ports:readonly WhatIfPort[];context():AssistantContext;
 showZone(zone:string):void;showGate(port:number):void;showRobots():Promise<RobotCounts|null>;select(id:string):boolean;
 robotMoments():Promise<RobotMoments|null>;showMoment(m:RobotMoment):void;stopAll(on:boolean):string;
 setClosure(next:{port:number;queue:number}|null):void;reduced():boolean;
};
const mmss=(s:number)=>`${Math.floor(s/60)}:${String(Math.floor(s%60)).padStart(2,'0')}`;
const OPTION:Record<WhatIfOption,[string,string]>={wait:['Ждать открытия','Фуры стоят у закрытых ворот'],reroute:['Перенаправить','Фуры идут на соседние ворота'],crew:['Перенаправить и усилить бригаду',`Разгрузка быстрее на ${Math.round((1-WHATIF.crew_unload_factor)*100)} % (допущение)`]};
export type Topic={kind:'gate';gate:number}|{kind:'late'}|{kind:'robots';moment?:RobotMomentKind}|{kind:'stop';on:boolean}|{kind:'problem'}|{kind:'object';id:string}|{kind:'unknown'};
export function matchTopic(text:string):Topic{
 const q=text.toLowerCase().replace(/ё/g,'е'),id=text.toUpperCase().match(/\b(?:DEMO-FL\d+|FL\d+|[A-Z]\d{2})\b/);
 if(/останов|стоп/.test(q)&&!/почему/.test(q))return {kind:'stop',on:!/сним|отмен|убер/.test(q)};
 if(/продолж|возобнов/.test(q))return {kind:'stop',on:false};
 if(/ворот|закро/.test(q))return {kind:'gate',gate:Number(q.match(/ворот\D{0,6}(\d+)/)?.[1]??2)};
 if(id)return {kind:'object',id:id[0]};
 if(/заря[дж]|батаре/.test(q))return {kind:'robots',moment:'charge'};
 if(/уступ|пропуск/.test(q))return {kind:'robots',moment:'yield'};
 if(/дел[яи]т|распредел|назнач/.test(q))return {kind:'robots',moment:'share'};
 if(/робот|автомат/.test(q))return {kind:'robots'};
 if(/опазд|просроч|задерж/.test(q))return {kind:'late'};
 if(/проблем|затор|узк|где|риск|прогноз/.test(q))return {kind:'problem'};
 return {kind:'unknown'};
}
export function createAssistant(d:AssistantDeps){
 const log=d.root.querySelector<HTMLElement>('.tw-ask-log')!,form=d.root.querySelector('form')!,input=form.querySelector('input')!;
 let timer=0,play=0,run:{port:number;from:number;rows:WhatIfResult[]}|null=null;
 const node=(cls:string,parent:HTMLElement=log)=>{const e=document.createElement('div');e.className=cls;parent.append(e);return e;};
 const down=()=>{log.scrollTop=log.scrollHeight;};
 function say(text:string,source:string,after?:(box:HTMLElement)=>void){
  clearInterval(timer);const box=node('tw-ask-a'),p=document.createElement('p');box.append(p);
  const finish=()=>{clearInterval(timer);p.textContent=text;const s=document.createElement('small');s.textContent=source;box.append(s);after?.(box);down();};
  if(d.reduced()){finish();return;}
  let n=0;timer=window.setInterval(()=>{n+=3;if(n>=text.length){finish();return;}p.textContent=text.slice(0,n);down();},22);
 }
 const source=(t:number)=>`Демо-смена, ${mmss(t)}`;
 function stop(){cancelAnimationFrame(play);play=0;if(run){run=null;d.setClosure(null);log.querySelectorAll('.tw-wi').forEach(e=>e.toggleAttribute('inert',true));}}
 function whatIf(gate:number){
  const port=gate-1;if(!d.ports[port]){say(`Ворот ${gate} на складе нет: есть с 1 по ${d.ports.length}.`,'План склада');return;}
  const {t}=d.context(),open=simulateGateClosure(d.ports,port,t,'open'),rows=(['wait','reroute','crew'] as const).map(o=>simulateGateClosure(d.ports,port,t,o)),best=bestOption(rows),mine={port,from:t,rows};
  run=mine;d.setClosure({port,queue:0});d.showGate(port);
  say(`Закрыл ворота ${gate} на второй копии и проиграл следующие 30 минут. Лучший вариант: «${OPTION[best.option as WhatIfOption][0].toLowerCase()}». Примем ${best.served} из ${best.arrived} фур, среднее ожидание ${mmss(best.mean_wait_s)}. С открытыми воротами было бы ${open.served} и ${mmss(open.mean_wait_s)}.`,`Расчёт по расписанию фур демо-смены с ${mmss(t)}`,box=>{
   if(run!==mine)return;
   const card=node('tw-wi',box);card.innerHTML=`<div class="tw-wi-time"><span>Через <b>0:00</b></span><span>В очереди: <b>0</b></span></div><div class="tw-wi-bar"><i></i></div>${rows.map(r=>{const o=r.option as WhatIfOption;return `<button type="button" data-option="${o}" aria-pressed="false"><b>${OPTION[o][0]}${r===best?' <em>лучший</em>':''}</b><small>${OPTION[o][1]}</small><span>${r.served} из ${r.arrived} фур · ожидание ${mmss(r.mean_wait_s)} · очередь до ${r.max_queue}</span></button>`;}).join('')}<button type="button" class="tw-wi-end">Открыть ворота</button>`;
   const [clock,queue]=card.querySelectorAll<HTMLElement>('.tw-wi-time b'),bar=card.querySelector<HTMLElement>('.tw-wi-bar i')!;
   const start=(r:WhatIfResult)=>{
    cancelAnimationFrame(play);for(const b of card.querySelectorAll<HTMLElement>('[data-option]'))b.setAttribute('aria-pressed',String(b.dataset.option===r.option));
    const t0=performance.now(),length=d.reduced()?0:9000;let shown=-1;
    const step=(now:number)=>{if(run!==mine)return;const u=length?Math.min(1,(now-t0)/length):1,s=u*WHATIF.horizon_s,q=r.queueAt(Math.min(s,WHATIF.horizon_s-1));clock.textContent=mmss(s);bar.style.transform=`scaleX(${u})`;if(q!==shown){shown=q;queue.textContent=String(q);d.setClosure({port,queue:q});}if(u<1)play=requestAnimationFrame(step);};
    play=requestAnimationFrame(step);
   };
   for(const b of card.querySelectorAll<HTMLElement>('[data-option]'))b.addEventListener('click',()=>start(rows.find(r=>r.option===b.dataset.option)!));
   card.querySelector('.tw-wi-end')!.addEventListener('click',stop);start(rows[0]);
  });
 }
 const MOMENT:Record<RobotMomentKind,[string,(m:RobotMoment)=>string]>={
  share:['Как делят задания',m=>`${m.robot_id} берёт задание. Диспетчер сравнил машины и выбрал ту, что закончит раньше и не столкнётся с другими. Почему не взял остальных, видно в карточке.`],
  yield:['Уступает человеку',m=>`${m.robot_id} видит человека впереди: замедляется, останавливается и ждёт, пока путь освободится. Ближе всего человек прошёл в ${m.distance_m!.toFixed(1).replace('.',',')} м.`],
  charge:['Едет на зарядку',m=>`${m.robot_id} возвращается на станцию с зарядом ${Math.floor(m.battery!*100)}\u00a0%. Пока он заряжается, задания берут другие машины.`],
 };
 async function moment(kind:RobotMomentKind){
  const r=await d.showRobots(),found=r?await d.robotMoments():null,m=found?.[kind];
  if(!m){say(r?'В этой смене такого момента не нашлось.':'Роботы ещё загружаются, спросите через несколько секунд.',source(d.context().t));return;}
  d.showMoment(m);say(MOMENT[kind][1](m),`${source(m.at_s)} · расписание роботов`,momentButtons);
 }
 function momentButtons(box:HTMLElement){
  log.querySelectorAll('[data-moments]').forEach(e=>e.remove());const row=node('tw-ask-chips',box);row.dataset.moments='';
  for(const k of ['share','yield','charge'] as const){const b=document.createElement('button');b.type='button';b.dataset.moment=k;b.textContent=MOMENT[k][0];b.addEventListener('click',()=>{node('tw-ask-q').textContent=MOMENT[k][0];void moment(k);});row.append(b);}
 }
 async function ask(text:string){
  const q=text.trim().slice(0,200);if(!q)return;stop();node('tw-ask-q').textContent=q;down();
  const topic=matchTopic(q),c=d.context();
  if(topic.kind==='gate')return whatIf(topic.gate);
  if(topic.kind==='object')return say(d.select(topic.id)?`Показываю ${topic.id}. Карточка с состоянием открыта рядом.`:`Не нашёл ${topic.id} в этой смене.`,source(c.t));
  if(topic.kind==='stop')return say(d.stopAll(topic.on),'Концепт · команды на склад не отправляются');
  if(topic.kind==='robots'&&topic.moment)return moment(topic.moment);
  if(topic.kind==='robots'){const r=await d.showRobots();return r?say(`Переключил вторую копию на автоматизацию. Роботов ${r.total}: ${([['в работе',r.working],['ждут задания',r.waiting],['на зарядке',r.charging],['уступают дорогу',r.yielding]] as const).filter(x=>x[1]).map(x=>x.join(' ')).join(', ')}.`,source(c.t),momentButtons):say('Роботы ещё загружаются, спросите через несколько секунд.',source(c.t));}
  if(topic.kind==='late'){
   if(!c.late)return say('Смена ещё загружается.',source(c.t));
   const p=c.problems[0];if(p)d.showZone(p.zone);
   return say(`Сейчас просрочено ${c.late.A} на складе A и ${c.late.B} на складе B. ${p?`Больше всего мешает: ${p.title.toLowerCase()}. ${p.cause}.`:'Открытых происшествий сейчас нет.'}`,source(c.t));
  }
  if(topic.kind==='problem'){
   const a=openForecasts(c.alerts)[0];
   if(a){d.showZone(a.zone_id);// Only the advice given for this very warning.
    const r=c.recommendations.find(r=>r.id===a.id.replace(/^([AB]:)/,'$1rec:'));return say(`${a.text} Событие ${forecastCountdown(a,c.t)}.${r?` Совет: ${r.text}`:''}`,`${source(c.t)} · правило диспетчера`);}
   const p=c.problems[0];if(p)d.showZone(p.zone);
   return say(p?`${p.title}. ${p.cause}.`:'Сейчас открытых проблем нет.',source(c.t));
  }
  say('Пока отвечаю про проблемы, опоздания, роботов, закрытие ворот, остановку и технику по номеру, например FL02.','Концепт');
 }
 form.addEventListener('submit',e=>{e.preventDefault();const q=input.value;input.value='';void ask(q);});
 for(const b of d.root.querySelectorAll<HTMLElement>('[data-ask]'))b.addEventListener('click',()=>void ask(b.dataset.ask!));
 return {ask,stop,dispose(){clearInterval(timer);stop();}};
}
