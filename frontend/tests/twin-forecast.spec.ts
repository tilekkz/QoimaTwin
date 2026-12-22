import {expect,test} from '@playwright/test';
import {forecastCountdown,openForecasts} from '../src/adaptive-v3/twin/twinForecast';
import type {DispatchAlert} from '../src/adaptive-v3/twin/twinDispatcher';

const base=process.env.QOIMA_TEST_BASE_URL??'http://127.0.0.1:5173';
const alert=(id:string,status:DispatchAlert['status'],predicted_at_s:number|null)=>({id,status,predicted_at_s}) as DispatchAlert;

test('only open warnings are shown, nearest first, and an unknown time is never a number',()=>{
 expect(openForecasts([alert('late','active',90),alert('done','confirmed',10),alert('none','active',null),alert('soon','active',40)]).map(a=>a.id)).toEqual(['soon','late','none']);
 expect(forecastCountdown(alert('a','active',92),48)).toBe('ожидается через 0:44');
 expect(forecastCountdown(alert('a','active',92),92)).toBe('ожидается с минуты на минуту');
 expect(forecastCountdown(alert('a','active',null),5)).toBe('время не определено');
});

test('a warning sits over the warehouse and «Почему?» opens the dispatcher\'s own numbers',async({page})=>{
 test.setTimeout(150_000);
 await page.goto(`${base}/twin-v3.html`);
 const twin=()=>(window as any).__QOIMA_TWIN_V3__;
 await page.waitForFunction(()=>!!(window as any).__QOIMA_TWIN_V3__?.snapshot().dispatcher,null,{timeout:90_000});
 await page.evaluate(()=>{const s=(window as any).__QOIMA_TWIN_V3__;s.setPlaying(false);s.seek(48);});void twin;
 const tag=page.locator('.tw-fc-tag:visible',{hasText:'FL01'});
 await expect(tag).toContainText('ожидается через 0:44');
 await tag.click();await expect(tag).toHaveAttribute('aria-expanded','true');
 const rule=await page.evaluate(()=>(window as any).__QOIMA_TWIN_V3__.snapshot().dispatcher.A.alerts.find((a:any)=>a.id.includes(':FL01:')).why.rule);
 await expect(page.locator('.tw-fc-card:visible .tw-fc-rule')).toHaveText(rule);
});
