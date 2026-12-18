import { test, expect } from '@playwright/test';
import { CueScheduler } from '../src/replay/sfx';
import type { VisualEvent } from '../src/replay/types';

// The V3 scenario sounds use this limiter (src/adaptive-v3/warehouseScenarioEffects.ts).
const cueEvent = (seq: number, kind = 'sku_picked'): VisualEvent => ({ seq, at_s: seq, phase: 0, kind, entity_id: 'source-' + seq, payload: {} });
test('sound limiter deduplicates, caps four voices and summarizes accelerated events', () => {
  const limiter = new CueScheduler();
  const events = Array.from({ length: 8 }, (_, i) => cueEvent(i));
  expect(limiter.plan(events, 0, 1)).toHaveLength(4); expect(limiter.count(0)).toBe(4);
  expect(limiter.plan(events, .1, 1)).toEqual([]);
  limiter.reset(); const summary = limiter.plan([...events, cueEvent(20, 'order_dispatched')], 1, 60);
  expect(summary).toHaveLength(1); expect(summary[0].frequency).toBe(880);
  expect(limiter.plan([cueEvent(21)], 2, 60)).toEqual([]);
  limiter.stop(); expect(limiter.count(2)).toBe(0);
});
