import {expect,test} from '@playwright/test';
import {matchTopic} from '../src/adaptive-v3/twin/twinAssistant';
import {bestOption,simulateGateClosure} from '../src/adaptive-v3/twin/twinWhatIf';
const baseURL=(process.env.QOIMA_TEST_BASE_URL||'http://127.0.0.1:4173').replace(/\/$/,'');
const PORTS=['inbound','inbound','inbound','outbound','outbound','outbound'].map((direction,i)=>({port_id:'P'+i,direction}));

test('closing a gate never helps, and every truck is accounted for',()=>{
 for(const from of [0,100,333,900])for(let gate=0;gate<6;gate++){
  const run=(o:Parameters<typeof simulateGateClosure>[3])=>simulateGateClosure(PORTS,gate,from,o),open=run('open'),wait=run('wait'),re=run('reroute'),crew=run('crew');
  for(const r of [open,wait,re,crew]){expect(r.arrived).toBe(open.arrived);expect(r.served+r.queueAt(1799.99)).toBe(r.arrived);expect(r.max_queue).toBeGreaterThanOrEqual(r.queueAt(1700));}
  expect(open.mean_wait_s).toBeLessThanOrEqual(Math.min(wait.mean_wait_s,re.mean_wait_s));
  expect(crew.served).toBeGreaterThanOrEqual(re.served);expect(crew.mean_wait_s).toBeLessThanOrEqual(re.mean_wait_s);
  if(from===100&&gate===1)console.log([open,wait,re,crew].map(r=>`${r.option} ${r.served}/${r.arrived} ${Math.round(r.mean_wait_s)}s q${r.max_queue}`).join(' | '),bestOption([wait,re,crew]).option);
 }
});
test('questions reach the right topic',()=>{
 expect(matchTopic('Что если закроются ворота 5?')).toEqual({kind:'gate',gate:5});
 expect(matchTopic('Почему заказы опаздывают?').kind).toBe('late');
 expect(matchTopic('Где сейчас проблема?').kind).toBe('problem');
 expect(matchTopic('Чем заняты роботы?').kind).toBe('robots');
 expect(matchTopic('где FL02')).toEqual({kind:'object',id:'FL02'});
 expect(matchTopic('погода').kind).toBe('unknown');
});
test('the assistant answers from the shift and plays the gate closure on the second copy',async({page})=>{
 test.setTimeout(150_000);const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.setViewportSize({width:1600,height:900});await page.goto(`${baseURL}/twin-v3.html`);
 await page.waitForFunction(()=>!!(window as any).__QOIMA_TWIN_V3__?.snapshot().dispatcher,null,{timeout:80_000});
 await page.evaluate(()=>{const a=(window as any).__QOIMA_TWIN_V3__;a.setPlaying(false);a.seek(60);});
 await page.locator('button[data-open="ask"]').click();const panel=page.locator('#tw-ask');
 await expect(panel).toContainText('Концепт интерфейса · демонстрационные данные');
 await panel.locator('input').fill('Почему заказы опаздывают?');await panel.locator('input').press('Enter');
 const late=await page.evaluate(()=>(window as any).__QOIMA_TWIN_V3__.snapshot().warehouse_motion.A.summary.late_orders);
 await expect(panel.locator('.tw-ask-a').first()).toContainText(`просрочено ${late} на складе A`,{timeout:20_000});
 await panel.locator('[data-ask*="ворота"]').click();
 await expect(panel.locator('.tw-wi [data-option]')).toHaveCount(3,{timeout:30_000});
 await expect(panel.locator('.tw-wi [data-option="wait"]')).toHaveAttribute('aria-pressed','true');
 await expect(panel.locator('.tw-wi-time b').first()).toHaveText('30:00',{timeout:40_000});
 await panel.locator('.tw-wi-end').click();expect(errors).toEqual([]);
});
test('questions about robots and the stop reach their scenes',()=>{
 expect(matchTopic('Как роботы делят задания?')).toEqual({kind:'robots',moment:'share'});
 expect(matchTopic('Покажи, как робот уступает человеку')).toEqual({kind:'robots',moment:'yield'});
 expect(matchTopic('Когда едут на зарядку?')).toEqual({kind:'robots',moment:'charge'});
 expect(matchTopic('Останови всю технику')).toEqual({kind:'stop',on:true});
 expect(matchTopic('Сними стоп')).toEqual({kind:'stop',on:false});
 expect(matchTopic('Продолжай')).toEqual({kind:'stop',on:false});
});
test('robot moments are what the schedule says, and «Стоп» holds the clock until released',async({page})=>{
 test.setTimeout(180_000);const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.setViewportSize({width:1600,height:900});await page.goto(`${baseURL}/twin-v3.html?copy=C`);
 await page.waitForFunction(()=>!!(window as any).__QOIMA_TWIN_V3__?.snapshot().robots,null,{timeout:100_000});
 const seen=await page.evaluate(async()=>{
  const api=(window as any).__QOIMA_TWIN_V3__,m=await api.robotMoments();api.setPlaying(false);
  const at=(x:any)=>{api.seek(x.at_s);return api.snapshot().robots.robots.find((r:any)=>r.id===x.robot_id);};
  return {m,yield:at(m.yield),charge:at(m.charge)};
 });
 expect(seen.yield.phase).toBe('yield');expect(seen.m.yield.distance_m).toBeLessThan(4);
 expect(seen.charge.phase).toBe('charging');expect(seen.m.charge.battery).toBeLessThan(.6);expect(seen.m.share).not.toBeNull();
 const state=()=>page.evaluate(()=>{const a=(window as any).__QOIMA_TWIN_V3__;return {...a.stop(),t:a.snapshot().t,playing:a.snapshot().playing};});
 await page.evaluate(()=>{const a=(window as any).__QOIMA_TWIN_V3__;a.seek(100);a.setPlaying(true);});
 await page.locator('#tw-stop-btn').click();await expect(page.locator('#tw-stop')).toContainText('роботы на складе C (33)');
 await expect.poll(async()=>{const s=await state();return s.stopped&&s.level===1&&!s.playing;},{timeout:30_000}).toBe(true);
 const held=(await state()).t;await page.evaluate(()=>(window as any).__QOIMA_TWIN_V3__.setPlaying(true));await page.waitForTimeout(600);
 expect((await state()).t).toBe(held);await expect(page.locator('#tw-play')).toBeDisabled();
 await page.locator('#tw-stop-release').click();await expect(page.locator('#tw-stop')).toBeHidden();
 await expect.poll(async()=>(await state()).t,{timeout:30_000}).toBeGreaterThan(held);expect(errors).toEqual([]);
});
