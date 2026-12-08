import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import {chromium} from '@playwright/test';

registerHooks({resolve(specifier,context,next){
  if(specifier.startsWith('.')&&context.parentURL){
    const url=new URL(specifier+'.ts',context.parentURL);
    if(url.protocol==='file:'&&existsSync(url))return {url:url.href,shortCircuit:true};
  }
  return next(specifier,context);
},load(url,context,next){
  if(url.startsWith('file:')&&url.endsWith('.ts')){
    const source=readFileSync(new URL(url),'utf8');
    const {outputText}=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}});
    return {format:'module',source:outputText,shortCircuit:true};
  }
  if(url.startsWith('file:')&&url.endsWith('.json')&&url.includes('/src/')){
    const result=next(url,{...context,importAttributes:{type:'json'}});
    return {format:'module',source:'export default '+String(result.source),shortCircuit:true};
  }
  return next(url,context);
}});

const front=fileURLToPath(new URL('..',import.meta.url));
const data=async file=>readFile(path.join(front,'public/data',file),'utf8');
const {adaptWarehouseV3}=await import('../src/adaptive-v3/warehouseAdapter.ts');
const {validateRoutePolicy}=await import('../src/adaptive-v3/warehouseRouting.ts');
const {createBlockRebuildWarehouseLayoutPlan}=await import('../src/adaptive-v3/warehouseLayoutPlan.ts');
const {validateWarehouseLayoutPlanAccess}=await import('../src/adaptive-v3/warehouseLayoutAccess.ts');
const {createTwinShiftGenerator}=await import('../src/adaptive-v3/twin/twinShift.ts');
const {createTwinRobots,ROBOT_ASSUMPTIONS}=await import('../src/adaptive-v3/twin/twinRobots.ts');
const texts={fixture:await data('v3/warehouse-fixture-v3.json'),layout:await data('adaptive-v3/layout-manifest.json'),
  registry:await data('v3/worker-registry-v3.json'),profiles:await data('v3/worker-profiles-v3.json')};
const sha=s=>createHash('sha256').update(s).digest('hex');
const bundle=await adaptWarehouseV3(texts);
texts.policy=await data('v3/route-policy-v3.json');
const policy=await validateRoutePolicy(texts.policy,bundle);
const layout=await createBlockRebuildWarehouseLayoutPlan(bundle,texts);
const access=await validateWarehouseLayoutPlanAccess(bundle,layout);
assert(access.ok,access.reasons.join(','));
const shift=createTwinShiftGenerator(bundle,policy,layout,access);
console.time('robot-schedule');
const generator=createTwinRobots(bundle,layout,shift);
console.timeEnd('robot-schedule');
const diverted=generator.packingJobs.filter(job=>job.incident==='belt-jam');
assert.equal(diverted.length,1);
assert.equal(diverted[0].station,1);
assert.equal(diverted[0].release,shift.beltJobs.find(job=>job.id===diverted[0].id).release);
const events=generator.snapshot(0).robot_events;
assert.equal(events.length,3);
const {SHIFT_PROBLEMS}=await import('../src/adaptive-v3/twin/twinShiftProblems.ts');
for(const event of events){
  const source=SHIFT_PROBLEMS.find(p=>p.id===event.kind);
  assert.equal(event.at_s,source.start);
  assert.equal(event.zone_id,source.zone);
  assert(event.resolved_at_s-event.at_s<(source.end-source.start)/4);
}
const counts={},failures={rack:[],robot:[],human:[],battery:[],task:[]};
const radius=r=>ROBOT_ASSUMPTIONS[r.kind].radius_m;
const height=r=>ROBOT_ASSUMPTIONS[r.kind].height_m;
const distance=(a,b)=>Math.hypot(a[0]-b[0],a[2]-b[2]);
const overlaps=(a,b)=>a.position[1]<b.position[1]+height(b)&&b.position[1]<a.position[1]+height(a);
const crew=(active,t)=>shift.sample('B',t).workers.filter(p=>p.vehicle===null).map(p=>{
  const person=active.workerAt(p,t),offset=person.cart?-.48:0;
  return {position:[person.x+Math.sin(person.yaw)*offset,person.y,person.z+Math.cos(person.yaw)*offset],cart:person.cart};
});
const examples={};
for(let t=0;t<=1800;t+=.5){
  const robots=generator.at(t).robots;
  const people=crew(generator,t);
  for(const [i,robot] of robots.entries()){
    const [x,y,z]=robot.position,r=radius(robot);
    counts[robot.id]??={};counts[robot.id][robot.phase]=(counts[robot.id][robot.phase]??0)+1;
    if(!robot.phase||robot.battery<0||robot.battery>1||robot.battery<ROBOT_ASSUMPTIONS.battery_threshold&&!['charging','to-charge'].includes(robot.phase))failures.battery.push({t,robot});
    if(robot.phase==='waiting'&&robot.moving||robot.phase!=='waiting'&&robot.phase!=='charging'&&(!robot.task||robot.task.release_s>t))failures.task.push({t,robot});
    for(const m of layout.modules){
      const box=m.outer_bounds_world;
      if(y>=box.max[1]||y+height(robot)<=box.min[1])continue;
      const closest=[Math.max(box.min[0],Math.min(x,box.max[0])),0,Math.max(box.min[2],Math.min(z,box.max[2]))];
      if(distance(robot.position,closest)<r)failures.rack.push({t,id:robot.id,position:robot.position,module:m.module_id});
    }
    for(const other of robots.slice(i+1))if(overlaps(robot,other)&&distance(robot.position,other.position)<r+radius(other))failures.robot.push({t,a:robot.id,b:other.id});
    const human=people.find(p=>distance(robot.position,p.position)<ROBOT_ASSUMPTIONS.safety_radius_m);
    if(robot.moving&&y<2&&robot.phase!=='yield'&&human)failures.human.push({t,robot});
    if(t>=50&&robot.kind==='amr'&&robot.loaded&&!examples.amr&&layout.modules.some(m=>distance(robot.position,m.position_world)<2.3))examples.amr={t,robot};
    if(t>=50&&robot.kind==='arm'&&robot.loaded&&!examples.arm)examples.arm={t,robot};
    if(t>=50&&robot.kind==='drone'&&robot.activity>0&&!examples.drone)examples.drone={t,robot};
    if(t>=65&&robot.kind==='amr'&&robot.moving&&robot.phase==='yield'&&human&&!human.cart&&!examples.yield
      &&people.every(person=>distance(robot.position,person.position)>(person.cart?2.5:1.37)))examples.yield={t,robot,human};
  }
}
const geometry={samples:3601,counts,failures:Object.fromEntries(Object.entries(failures).map(([k,v])=>[k,{count:v.length,first:v.slice(0,4)}]))};
console.log(JSON.stringify({samples:geometry.samples,failures:geometry.failures}));
assert(Object.values(failures).every(list=>!list.length));
assert(Object.values(counts).every(phases=>phases.working>0),'Every robot performs a task during the shift');
const totals={};for(const phases of Object.values(counts))for(const [k,v] of Object.entries(phases))totals[k]=(totals[k]??0)+v;
const all=Object.values(totals).reduce((a,b)=>a+b,0),part=k=>(totals[k]??0)/all;
const shares={active:part('working')+part('with-picker'),waiting:part('waiting'),yield:part('yield'),charging:part('charging')+part('to-charge')};
console.log('Robot phase shares',JSON.stringify(Object.fromEntries(Object.entries(shares).map(([k,v])=>[k,+v.toFixed(3)]))));
assert(shares.active>=.70,'C keeps robots busy: active share '+shares.active);
// The inventory drone follows the sourced 20-minute flight / 60-minute charge cycle, so it idles more than the fleet.
assert(shares.waiting<=.25,'Waiting share '+shares.waiting);
assert(shares.yield<=.15,'Yield share '+shares.yield);
geometry.shares=shares;
const comparison=createTwinRobots(bundle,layout,createTwinShiftGenerator(bundle,policy,layout,access));
for(let i=49;i>=0;i--){
  const t=(i*1597%1801)+.13;
  assert.deepEqual(comparison.snapshot(t),generator.snapshot(t));
}
console.log('Robot reservations and 50 deterministic seek samples passed.');

if(!process.argv.includes('--pure')) {
  const origin=process.env.QOIMA_QA_ORIGIN??'http://127.0.0.1:4191';
  const root=path.dirname(front),out=path.join(root,'assets/v3/iterations/twin/robots-stage1');
  await mkdir(out,{recursive:true});
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--use-angle=d3d11','--mute-audio','--no-proxy-server']});
  const errors=[];
  try {
    const page=await browser.newPage({viewport:{width:1920,height:1080},reducedMotion:'reduce'});
    page.setDefaultTimeout(12000);
    page.on('pageerror',e=>errors.push(e.stack??e.message));
    page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
    const run=(fn,arg)=>page.evaluate(fn,arg);
    const ready=()=>page.waitForFunction(()=>window.__QOIMA_TWIN_V3__?.snapshot().phase==='ready',null,{timeout:90000});
    const frames=()=>run(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const state=()=>run(()=>JSON.stringify(window.__QOIMA_TWIN_V3__.snapshot())).then(JSON.parse);
    const seek=t=>run(t=>window.__QOIMA_TWIN_V3__.seek(t),t);
    const b=page.locator('button[data-copy=B]'),c=page.locator('button[data-copy=C]');
    await page.goto(origin+'/twin-v3.html?t=200',{waitUntil:'domcontentloaded'});
    await ready();await frames();
    const baseline=await state();
    assert.equal(baseline.robots,null);
    // dispatcher (stage 3) is new and built in idle time; the HEAD comparison covers everything that existed before.
    const {perf,scene,robots,dispatcher,...rest}=baseline;
    const {renderer,magnifier,...stableScene}=scene;
    assert.deepEqual(magnifier,{enabled:false,visible:false,zoom:4,draws:0,captures:0,disposed:false,pending_frame:false,kind:'optical-3d',target_pixels:0});
    const headDigest='d8cdf99aa3c49f3f74058bc008ec1136b1b5f69ea0be0f1ed29809441ef1df93';
    assert.equal(sha(JSON.stringify({...rest,scene:stableScene})),headDigest,'HEAD 845fd37 B snapshot at 03:20');
    const cLabel=page.locator('.tw-layer[data-variant=B] .tw-vlabel');
    const active=async()=>{
      assert.equal(await c.getAttribute('aria-pressed'),'true');
      assert.equal(await b.getAttribute('aria-pressed'),'false');
      assert.match(await cLabel.innerText(),/Автоматизация · демонстрация/);
      // The C schedule is built in idle slices after the click; wait for it instead of racing it.
      await page.waitForFunction(()=>!!window.__QOIMA_TWIN_V3__.snapshot().robots,null,{timeout:45000});
      const snapshot=await state();
      assert.equal(snapshot.robots.copy,'C');
      assert.equal(snapshot.robots.robots.length,generator.at(0).robots.length);
      assert.equal(snapshot.mode,'side');
    };
    await c.click();await active();
    assert.equal(new URL(page.url()).searchParams.get('copy'),'C');
    await b.click();
    assert.equal((await state()).robots,null);
    assert.equal(await b.getAttribute('aria-pressed'),'true');
    assert.match(await cLabel.innerText(),/После перестройки/);
    await page.goto(origin+'/twin-v3.html?copy=C&t=200',{waitUntil:'domcontentloaded'});
    await ready();await active();
    for(const t of [59,73,161]){
      await seek(t);
      assert.match(await page.locator('#tw-robots-status').innerText(),/Реакция системы/);
    }
    await seek(200);
    const close=async (example,span,dir=[.29,1,1])=>{
      assert(example,'Missing staged screenshot subject');
      const {t,robot:{position:[x,y,z],kind}}=example;
      const height={amr:.34,agv:.63,arm:.65,drone:.17}[kind];
      await run(({t,x,y,z,span,dir})=>{const twin=window.__QOIMA_TWIN_V3__;twin.seek(t);twin.fly([x,y,z+84],span,dir);},{t,x,y:y+height,z,span,dir});
      await frames();
    };
    const capture=name=>page.screenshot({path:path.join(out,name+'.png'),timeout:15000});
    await close(examples.amr,10,[.2,1.7,-1]);
    await capture('02-amr-at-rack');
    const center=await run(()=>{
      const card=document.querySelector('#tw-shift').getBoundingClientRect();
      return {x:(card.right+12+innerWidth-14)/2,y:innerHeight/2};
    });
    await page.mouse.click(center.x,center.y);
    await page.waitForFunction(expected=>window.__QOIMA_TWIN_V3__.snapshot().selected===expected,examples.amr.robot.id);
    await page.locator('section[data-sheet=sel][data-open=true] #tw-rstatus').waitFor();
    assert.match(await page.locator('#tw-selection').textContent(),/AMR/);
    await page.locator('.tw-layer[data-variant=B] .tw-ring').waitFor({state:'visible'});
    await page.locator('section[data-sheet=sel] [data-close]').click();
    await close(examples.amr,10,[.2,1.7,-1]);
    await page.locator('.warehouse-magnifier-toggle').focus();
    await page.keyboard.press('Space');
    await page.mouse.move(center.x,center.y);
    const lens=page.locator('.warehouse-magnifier-lens');
    await page.waitForFunction(()=>{const el=document.querySelector('.warehouse-magnifier-lens');return !el.hidden&&Number(el.dataset.draws)>0;});
    assert.match(await lens.innerText(),/C ·/);
    const lensInterior=async()=>{
      const {x,y,width,height}=await lens.boundingBox();
      return page.screenshot({clip:{x:x+width*.25,y:y+height*.24,width:width*.5,height:height*.5}});
    };
    const cPixels=await lensInterior();
    await page.keyboard.press('Escape');
    await b.click();
    await page.locator('.warehouse-magnifier-toggle').focus();
    await page.keyboard.press('Space');
    await page.mouse.move(center.x,center.y);
    await page.waitForFunction(()=>{const el=document.querySelector('.warehouse-magnifier-lens');return !el.hidden&&Number(el.dataset.draws)>0;});
    assert.match(await lens.innerText(),/B ·/);
    const bPixels=await lensInterior();
    assert.notEqual(sha(cPixels),sha(bPixels));
    await page.keyboard.press('Escape');
    await c.click();
    await close(examples.arm,10,[.12,.93,1]);
    await capture('03-packing-arm');
    await close(examples.drone,12,[.52,1.2,1]);
    await capture('04-long-inventory-drone');
    // Since stage 1.1 an AMR beside its own picker is work, so a shift may have no yield at all (share 0): capture only when one exists.
    if(examples.yield){await close(examples.yield,10,[.35,1,1]);await capture('05-amr-yield');}
    await seek(200);
    await page.locator('#tw-home').click();
    await frames();await active();
    assert.equal((await state()).t,200);
    assert.equal((await state()).playing,false);
    const cOverview=await capture('01-side-03m20');
    const blueInCopy=png=>run(async encoded=>{
      const response=await fetch('data:image/png;base64,'+encoded);
      const bitmap=await createImageBitmap(await response.blob());
      const canvas=new OffscreenCanvas(bitmap.width,bitmap.height),ctx=canvas.getContext('2d');
      ctx.drawImage(bitmap,0,0);bitmap.close();
      const pixels=ctx.getImageData(660,564,910,360).data;
      let count=0;
      for(let i=0;i<pixels.length;i+=4)if(pixels[i+2]>90&&pixels[i+2]>pixels[i+1]*1.49&&pixels[i+2]>pixels[i]*1.63)count++;
      return count;
    },png.toString('base64'));
    const cBlue=await blueInCopy(cOverview);
    await b.click();await frames();
    const bBlue=await blueInCopy(await page.screenshot());
    assert(cBlue>bBlue+30,'Blue robot geometry is visible in the lower warehouse at full view');
    await c.click();
    assert.deepEqual(errors,[]);
    if(process.argv.includes('--measure')) {
      const measure=async variant=>{
        await (variant==='C'?c:b).click();
        await seek(200);await frames();
        return run(async()=>{
          const twin=window.__QOIMA_TWIN_V3__,gl=document.querySelector('#tw-viewport canvas').getContext('webgl2');
          const timer=gl.getExtension('EXT_disjoint_timer_query_webgl2'),debug=gl.getExtension('WEBGL_debug_renderer_info');
          const renderer=debug&&gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
          const frame=()=>new Promise(requestAnimationFrame);
          twin.setPlaying(true);
          for(let i=0;i<60;i++)await frame();
          const intervals=[];let previous=await frame(),draws=twin.snapshot().perf.totals.draws;
          for(let i=0;i<180;i++){const now=await frame();intervals.push(now-previous);previous=now;}
          draws=twin.snapshot().perf.totals.draws-draws;
          twin.setPlaying(false);
          const timings=[];
          if(timer) {
            const queries=[];
            for(let i=0;i<90;i++){
              await frame();
              const query=gl.createQuery();
              gl.beginQuery(timer.TIME_ELAPSED_EXT,query);
              twin.seek(200+i*.04);
              gl.endQuery(timer.TIME_ELAPSED_EXT);
              queries.push(query);
            }
            for(let i=0;i<90&&!gl.getQueryParameter(queries.at(-1),gl.QUERY_RESULT_AVAILABLE);i++)await frame();
            if(!gl.getParameter(timer.GPU_DISJOINT_EXT))for(const q of queries)if(gl.getQueryParameter(q,gl.QUERY_RESULT_AVAILABLE))timings.push(gl.getQueryParameter(q,gl.QUERY_RESULT)/1e6);
            queries.forEach(q=>gl.deleteQuery(q));
          }
          return {renderer,timer:!!timer,intervals,timings,draws};
        });
      };
      const runs=[];
      for(const variant of ['B','C','B','C'])runs.push({variant,...await measure(variant)});
      await writeFile(path.join(root,'work/v3/robots-performance.json'),JSON.stringify(runs));
      const average=data=>data.reduce((s,v)=>s+v,0)/data.length;
      console.log(JSON.stringify(runs.map(({variant,renderer,intervals,timings,draws})=>({variant,renderer,fps:1000/average(intervals),drawFps:draws*1000/(average(intervals)*intervals.length),gpuMs:timings.length?average(timings):null,gpuSamples:timings.length}))));
    }
    assert.deepEqual(errors,[]);
    await writeFile(path.join(out,'checks.json'),JSON.stringify({passed:true,geometry,deterministic_samples:50,head_snapshot_sha256:headDigest,
      browser:{viewport:[1920,1080],B_C_toggle:true,deep_link:true,selection:true,magnifier:true,whole_warehouse:{bBlue,cBlue},errors},captures:examples},null,2)+'\n');
    console.log('Browser B/C contract, robot selection, magnifier and staged screenshots passed.');
  } catch(error) {
    if(errors.length)console.error(errors);
    throw error;
  } finally {
    await browser.close();
  }
}
