// P1-5: frame-rate measurement of the V3 3D views on this machine.
// Usage (from frontend/, with `npm run build` and `npm run preview` running):
//   node tools/measure-fps-v3.mjs [--url http://127.0.0.1:4173] [--seconds 60] [--speed 1|4|8] [--page twin] [--out file.json]
//   --page builder --warehouse <id>  measures builder-v3 orbiting a stored builder warehouse.
// requestAnimationFrame intervals are the delivered presentation intervals; this is not a GPU-only timing.
import {chromium} from '@playwright/test';
import os from 'node:os';
import {writeFileSync} from 'node:fs';

const arg=(name,fallback)=>{const i=process.argv.indexOf('--'+name);return i>0?process.argv[i+1]:fallback;};
const base=arg('url','http://127.0.0.1:4173').replace(/\/$/,''),seconds=Number(arg('seconds','60')),speed=Number(arg('speed','4')),which=arg('page','twin'),out=arg('out','');
const viewport={width:1366,height:768},WARMUP_MS=3000;

const browser=await chromium.launch({channel:'chrome',headless:true,args:['--use-angle=d3d11','--ignore-gpu-blocklist','--enable-gpu-rasterization']});
const page=await browser.newPage({viewport,deviceScaleFactor:1});
const errors=[];page.on('pageerror',e=>errors.push(String(e)));

// One rAF sampler for every scenario: frame intervals after a warm-up.
async function sample(){
 return page.evaluate(async({warm,secs})=>{
  await new Promise(r=>setTimeout(r,warm));
  const intervals=[];let last=performance.now();const start=last,end=start+secs*1000;
  await new Promise(done=>{const f=now=>{intervals.push(now-last);last=now;if(now<end)requestAnimationFrame(f);else done();};requestAnimationFrame(f);});
  return {intervals,window_s:(last-start)/1000};
 },{warm:WARMUP_MS,secs:seconds});
}
function summarize({intervals,window_s}){
 const s=[...intervals].sort((a,b)=>a-b),q=p=>s[Math.min(s.length-1,Math.floor(p*s.length))];
 return {window_s:+window_s.toFixed(3),frames:intervals.length,median_fps:+(1000/q(.5)).toFixed(1),mean_fps:+(intervals.length/window_s).toFixed(1),p95_frame_ms:+q(.95).toFixed(1),p99_frame_ms:+q(.99).toFixed(1),max_frame_ms:+s.at(-1).toFixed(1),frames_over_33ms:intervals.filter(x=>x>33.4).length,
  // When the long frames happen (seconds into the window) shows startup work versus steady-state hitches.
  long_frames_50ms_at_s:intervals.reduce((acc,x,i)=>{acc.t+=x;if(x>50)acc.list.push([+(acc.t/1000).toFixed(1),Math.round(x)]);return acc;},{t:0,list:[]}).list};
}

let scenario,extra={};
if(which==='twin'){
 await page.goto(`${base}/twin-v3.html?mode=side&t=0`);
 await page.waitForFunction(()=>window.__QOIMA_TWIN_V3__?.snapshot().phase==='ready',null,{timeout:180000});
 // The speed buttons sit in a collapsed panel at 1366×768; a DOM click uses the same handler.
 await page.evaluate(s=>{const b=document.querySelector(`button[data-speed="${s}"]`);if(!b)throw Error('no speed '+s);b.click();},speed);
 await page.evaluate(()=>window.__QOIMA_TWIN_V3__.setPlaying(true));
 const raw=await sample();
 extra=await page.evaluate(()=>{const s=window.__QOIMA_TWIN_V3__.snapshot();return {t:s.t,playing:s.playing,mode:s.mode,effects:s.effects,source_kind:s.source_kind,workers_per_copy:s.warehouse_motion?.A?.workers?.length??null,perf:s.perf};});
 scenario={name:`twin-v3 A/B side by side, demo shift playing at ${speed}x, overview camera`,...summarize(raw)};
}else if(which==='builder'){
 const id=arg('warehouse','');if(!id)throw Error('--warehouse <id> is required for --page builder');
 await page.goto(`${base}/builder-v3.html`);
 await page.waitForSelector('#bd-select option[value="'+id+'"]',{state:'attached',timeout:60000});
 await page.selectOption('#bd-select',id);
 await page.waitForFunction(()=>document.querySelector('#builder canvas'),null,{timeout:120000});
 await page.waitForTimeout(5000);
 // Continuous orbit drag keeps the renderer busy for the whole window.
 const box=await page.locator('#builder canvas').first().boundingBox();
 const cx=box.x+box.width/2,cy=box.y+box.height/2;
 await page.mouse.move(cx,cy);await page.mouse.down();
 let dragging=true;const orbit=(async()=>{for(let i=0;dragging;i++){await page.mouse.move(cx+Math.sin(i/40)*160,cy+Math.cos(i/55)*40);await page.waitForTimeout(16);}})();
 const raw=await sample();dragging=false;await orbit;await page.mouse.up();
 scenario={name:`builder-v3 warehouse ${id}, continuous orbit drag`,...summarize(raw)};
 extra=await page.evaluate(()=>({status:document.querySelector('#bd-status')?.textContent??null}));
}else throw Error('unknown --page '+which);

const gpu=await page.evaluate(()=>{const gl=document.createElement('canvas').getContext('webgl2');const ext=gl?.getExtension('WEBGL_debug_renderer_info');return {vendor:ext?gl.getParameter(ext.UNMASKED_VENDOR_WEBGL):null,renderer:ext?gl.getParameter(ext.UNMASKED_RENDERER_WEBGL):null};});
const report={measured_at:new Date().toISOString(),tool:'frontend/tools/measure-fps-v3.mjs',url:base,
 device:{os:`${os.type()} ${os.release()}`,cpu:os.cpus()[0]?.model.trim(),logical_cpus:os.cpus().length,memory_gb:+(os.totalmem()/2**30).toFixed(1),gpu},
 browser:{name:'Chrome (Playwright channel=chrome), headless',version:browser.version(),viewport,device_scale_factor:1,args:['--use-angle=d3d11','--ignore-gpu-blocklist','--enable-gpu-rasterization']},
 warmup_ms:WARMUP_MS,scenario,page_state:extra,page_errors:errors,acceptance:{criterion:'median FPS >= 30 (P1-5)',pass:scenario.median_fps>=30}};
await browser.close();
if(out)writeFileSync(out,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({scenario,gpu,acceptance:report.acceptance,errors:errors.length},null,1));
