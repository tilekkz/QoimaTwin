import type {DispatchAlert} from './twinDispatcher';

/** A dispatcher warning drawn on the warehouse itself: a tag over the zone with a countdown and «Почему?».
 *  Everything shown comes from the dispatcher's alert; nothing is estimated here. */
const mmss=(s:number)=>`${Math.floor(s/60)}:${String(Math.floor(s%60)).padStart(2,'0')}`;
const esc=(s:string)=>s.replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]!);
/** Warnings still open at the moment, nearest expected time first. */
export const openForecasts=(alerts:readonly DispatchAlert[])=>alerts.filter(a=>a.status==='active').sort((a,b)=>(a.predicted_at_s??Infinity)-(b.predicted_at_s??Infinity));
export const forecastCountdown=(a:DispatchAlert,t:number)=>a.predicted_at_s===null?'время не определено':a.predicted_at_s>t?`ожидается через ${mmss(a.predicted_at_s-t)}`:'ожидается с минуты на минуту';

export function createForecastTags(layer:HTMLElement,max=2){
 let openId:string|null=null;
 const tags=Array.from({length:max},()=>{
  const el=document.createElement('div'),b=document.createElement('button'),card=document.createElement('div');
  el.className='tw-fc';el.hidden=true;b.type='button';b.className='tw-fc-tag glass';b.innerHTML='<i></i><span><b></b><small></small></span><em>Почему?</em>';card.className='tw-fc-card glass';card.hidden=true;
  b.addEventListener('click',()=>{openId=openId===el.dataset.id?null:el.dataset.id??null;sync();});el.append(card,b);layer.append(el);
  return {el,b,card,title:b.querySelector('b')!,time:b.querySelector('small')!,w:0,h:0};
 });
 function sync(){for(const g of tags){const on=!g.el.hidden&&g.el.dataset.id===openId;g.card.hidden=!on;g.b.setAttribute('aria-expanded',String(on));}}
 return {
  /** `place` returns where the tag of a zone goes on screen, or null when it is out of view. */
  update(alerts:readonly DispatchAlert[],t:number,place:(zone:string,w:number,h:number)=>{x:number;y:number}|null){
   const open=openForecasts(alerts);
   tags.forEach((g,i)=>{
    const a=open[i];if(!a){g.el.hidden=true;return;}
    if(g.el.dataset.id!==a.id){g.el.dataset.id=a.id;g.title.textContent=`Прогноз: ${a.title}`;
     g.card.innerHTML=`<p>${esc(a.text)}</p><dl>${a.why.inputs.map(q=>`<div><dt>${esc(q.label)}</dt><dd>${esc(String(q.value))}${q.unit?' '+esc(q.unit):''}</dd></div>`).join('')}</dl><p class="tw-fc-rule">${esc(a.why.rule)}</p>`;g.w=0;}
    const time=forecastCountdown(a,t);if(g.time.textContent!==time)g.time.textContent=time;
    g.el.hidden=false;if(!g.w){g.w=g.b.offsetWidth;g.h=g.b.offsetHeight;}
    const q=place(a.zone_id,g.w,g.h);g.el.hidden=!q;if(q)g.el.style.transform=`translate(${q.x}px,${q.y}px) translate(-50%,-100%)`;
   });
   sync();
  },
  hide(){for(const g of tags)g.el.hidden=true;},
 };
}
