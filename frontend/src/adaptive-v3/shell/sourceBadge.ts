/**
 * One data-source badge per V3 screen: «демо» (synthetic fixture, staged pace),
 * «расчёт» (a stored backend run) or «проект» (a builder spec nobody has computed yet).
 * Pages declare their source with <meta name="qoima-data-source" content="demo|run|design">.
 * Shell pages show it in the navigation bar; other pages load this module and get a floating badge.
 */
export type DataSource='demo'|'run'|'design';
const LABEL:Record<DataSource,string>={demo:'Демо · не расчёт',run:'Расчёт',design:'Проект склада · без расчёта'};
const HINT:Record<DataSource,string>={
 demo:'Синтетические данные и постановочный темп. Числа на экране не являются результатом расчёта.',
 run:'Позиции и счётчики взяты из сохранённого прогона V3-координатора.',
 design:'Склад собран в конструкторе. Расчёт по нему ещё не запускался.',
};
const CSS=`.qs-source{display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 13px;border-radius:999px;font:600 12.5px/1 "Segoe UI",system-ui,sans-serif;white-space:nowrap;background:rgba(250,252,251,.82);border:1px solid rgba(28,42,40,.12);color:#1C2A28;box-shadow:0 1px 2px rgba(16,32,30,.06)}
.qs-source::before{content:"";width:8px;height:8px;border-radius:50%;background:#C98A1B}
.qs-source[data-qoima-source="run"]::before{background:#0E8076}
.qs-source[data-qoima-source="design"]::before{background:#5B6FB5}
.qs-source.is-inline{margin-left:auto;flex:none}
.qs-source.is-floating{position:fixed;left:12px;bottom:12px;z-index:60;backdrop-filter:blur(14px)}`;

const meta=()=>document.querySelector<HTMLMetaElement>('meta[name="qoima-data-source"]');
function declared():DataSource{const v=meta()?.content;return v==='run'||v==='design'?v:'demo';}
/** Creates or updates the page's badge. `detail` adds context, e.g. a run id. */
export function setDataSource(kind:DataSource,detail='',host?:Element){
 let el=document.getElementById('qs-source');
 if(!el){
  if(!document.getElementById('qs-source-css')){const s=document.createElement('style');s.id='qs-source-css';s.textContent=CSS;document.head.append(s);}
  el=document.createElement('span');el.id='qs-source';el.className='qs-source';el.setAttribute('role','status');
  // Inside the page's own header when it has one; floating only as a last resort.
  const header=document.querySelector('body > header');
  if(header){el.classList.add('is-inline');header.append(el);}else{el.classList.add('is-floating');document.body.append(el);}
 }
 if(host&&el.parentElement!==host){el.classList.remove('is-floating','is-inline');host.prepend(el);}
 el.dataset.qoimaSource=kind;el.textContent=LABEL[kind]+(detail?` · ${detail}`:'');el.title=HINT[kind];
 return el;
}
export const mountSourceBadge=(host?:Element)=>setDataSource(declared(),meta()?.dataset.detail??'',host);

// Every page that loads this module gets the badge; the shell then moves it into its bar.
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>mountSourceBadge());else mountSourceBadge();
